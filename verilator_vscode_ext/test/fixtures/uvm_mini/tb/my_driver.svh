typedef class my_cfg;

class my_driver extends uvm_driver #(my_item);
  `uvm_component_utils(my_driver)
  my_cfg cfg;
  protected int unsigned n_sent;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  extern virtual task run_phase(uvm_phase phase);
  extern protected task drive_item(my_item item);
endclass

task my_driver::run_phase(uvm_phase phase);
  forever begin
    seq_item_port.get_next_item(req);
    drive_item(req);
    `uvm_info("DRV", req.convert2string(), UVM_LOW)
    seq_item_port.item_done();
  end
endtask

task my_driver::drive_item(my_item item);
  @(posedge cfg.vif.clk);
  cfg.vif.data <= item.data;
  cfg.vif.valid <= 1'b1;
  n_sent++;
endtask

class my_scoreboard extends uvm_scoreboard;
  `uvm_component_utils(my_scoreboard)
  int unsigned n_checked;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  function void write(my_item t);
    n_checked++;
    if (t.last) `uvm_info("SB", t.convert2string(), UVM_LOW)
  endfunction
endclass

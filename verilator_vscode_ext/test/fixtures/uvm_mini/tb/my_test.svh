class my_test extends uvm_test;
  `uvm_component_utils(my_test)
  my_env env;
  my_cfg cfg;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual function void build_phase(uvm_phase phase);
    super.build_phase(phase);
    cfg = my_cfg::type_id::create("cfg");
    set_type_override_by_type(my_driver::get_type(), my_err_driver::get_type());
    env = my_env::type_id::create("env", this);
    env.cfg = cfg;
  endfunction
endclass

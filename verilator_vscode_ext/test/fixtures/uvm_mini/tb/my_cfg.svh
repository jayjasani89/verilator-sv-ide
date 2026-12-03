class my_cfg extends uvm_object;
  `uvm_object_utils(my_cfg)
  virtual my_if vif;
  int unsigned num_agents = 2;
  bit has_scoreboard = 1;

  function new(string name = "my_cfg");
    super.new(name);
  endfunction
endclass
